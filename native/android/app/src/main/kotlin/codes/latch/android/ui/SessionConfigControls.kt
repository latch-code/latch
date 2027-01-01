package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.canConfigure
import codes.latch.android.model.shownConfig
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.SecurityText
import codes.latch.core.SessionConfig
import codes.latch.core.SessionConfig.Kind

private fun Kind.title(zh: Boolean) = when (this) {
  Kind.PERMISSION -> if (zh) "权限" else "Permissions"
  Kind.MODEL -> if (zh) "模型" else "Model"
  Kind.THINKING -> if (zh) "思考" else "Thinking"
}

private val Kind.icon get() = when (this) {
  Kind.PERMISSION -> Icons.Outlined.Shield
  Kind.MODEL -> Icons.Outlined.Layers
  Kind.THINKING -> Icons.Outlined.Psychology
}

@Composable
internal fun SessionConfigControls(state: LatchUiState, busy: Boolean, onChoose: (String, String) -> Unit) {
  val config = state.shownConfig() ?: return
  val colors = LocalLatchColors.current
  val zh = state.isZh
  var open by remember(state.activeHostId, config.session, config.harness) { mutableStateOf<String?>(null) }
  Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
    for (control in config.controls) {
      val kind = control.kind
      val title = kind.title(zh)
      val label = control.selected?.name?.ifBlank { null }
        ?: control.current.takeIf { it.isNotEmpty() }?.let(SecurityText::escapeSecurityText) ?: title
      val amber = control.selected?.amber == true
      val saving = state.configFlight?.let { it.session == config.session && it.id == control.id } == true
      val tint = if (amber) colors.amber else colors.ink2
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier.weight(if (kind == Kind.MODEL) 1.35f else 1f, fill = false)
          .clip(RoundedCornerShape(14.dp)).clickable(role = Role.Button) { open = control.id }
          .heightIn(min = 44.dp).padding(horizontal = 6.dp)
          .semantics { contentDescription = "$title · $label" + if (saving) (if (zh) " · 正在保存" else " · Saving") else "" }
          .testTag("session_config_${kind.category}"),
      ) {
        Icon(kind.icon, null, Modifier.size(17.dp), tint = tint)
        Text(label, Modifier.weight(1f, fill = false), color = tint, style = MaterialTheme.typography.labelLarge,
          maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (saving) CircularProgressIndicator(Modifier.size(14.dp), color = tint, strokeWidth = 2.dp)
        else Icon(Icons.Filled.KeyboardArrowDown, null, Modifier.size(15.dp), tint = if (amber) tint else colors.muted)
      }
    }
  }
  val control = config.controls.singleOrNull { it.id == open } ?: return
  key(config.session, control.id) {
    ConfigSheet(state, config, control, busy, onDismiss = { open = null }) { value ->
      open = null
      onChoose(control.id, value)
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ConfigSheet(
  state: LatchUiState,
  config: SessionConfig,
  control: SessionConfig.Control,
  busy: Boolean,
  onDismiss: () -> Unit,
  choose: (String) -> Unit,
) {
  val zh = state.isZh
  val colors = LocalLatchColors.current
  var expanded by remember { mutableStateOf(false) }
  var query by remember { mutableStateOf("") }
  val title = control.kind.title(zh)
  val searchable = control.rows.size > 10
  val visible = remember(control.rows, query, expanded) {
    val filter = query.trim()
    control.rows.filter { row ->
      if (filter.isBlank()) expanded || !row.more
      else row.name.contains(filter, true) || row.description?.contains(filter, true) == true || row.group?.contains(filter, true) == true
    }
  }
  ModalBottomSheet(
    onDismissRequest = onDismiss,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor = colors.raised,
    shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
  ) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
      Text(title, style = MaterialTheme.typography.titleMedium, color = colors.ink)
      if (control.kind == Kind.MODEL) config.account?.let {
        val account = SecurityText.escapeSecurityText(state.accountNames[it] ?: it)
        Text(if (zh) "当前账号 · $account" else "Current account · $account", color = colors.muted, style = MaterialTheme.typography.bodySmall)
      }
      if (control.launch) Text(if (zh) "启动设置 · 未独立读回" else "Startup setting · Not independently verified",
        color = colors.muted, style = MaterialTheme.typography.bodySmall)
      if (control.rows.none { state.canConfigure(config, control, it) }) {
        Text(if (zh) "当前只能查看设置" else "These settings are read-only", style = MaterialTheme.typography.bodySmall, color = colors.muted)
      }
      if (searchable) OutlinedTextField(
        query, onValueChange = { query = it }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        placeholder = { Text(if (zh) "搜索" else "Search") },
      )
    }
    LazyColumn(Modifier.fillMaxWidth().testTag("session_config_options"), contentPadding = PaddingValues(bottom = 20.dp)) {
      itemsIndexed(visible, key = { _, row -> row.value }) { index, row ->
        if (row.group != null && row.group != visible.getOrNull(index - 1)?.group) {
          Text(row.group.orEmpty(), Modifier.padding(start = 20.dp, top = 12.dp, bottom = 4.dp), color = colors.muted,
            style = MaterialTheme.typography.labelMedium)
        }
        val current = row.value == control.current
        val allowed = state.canConfigure(config, control, row)
        val tone = if (row.amber) colors.amber else if (allowed || current) colors.ink else colors.muted
        val line = listOfNotNull(
          if (row.unclassified) (if (zh) "未归类" else "Unclassified") else null,
          row.unavailable ?: row.description,
          row.sets?.let { if (zh) "Latch 设置 $it" else "Latch sets $it" },
        ).joinToString(" · ")
        Row(
          verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
          modifier = Modifier.fillMaxWidth().then(if (current) Modifier.background(colors.rowSelectedFill) else Modifier)
            .semantics { selected = current }
            .clickable(enabled = allowed && !busy, role = Role.Button) { choose(row.value) }
            .heightIn(min = 52.dp).padding(horizontal = 20.dp, vertical = 10.dp),
        ) {
          Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(row.name.ifBlank { if (zh) "默认" else "Default" }, color = tone, style = MaterialTheme.typography.bodyLarge)
            if (line.isNotEmpty()) Text(line, color = if (row.amber) colors.amber else colors.muted, style = MaterialTheme.typography.bodySmall)
          }
          if (current) Icon(Icons.Filled.Check, null, Modifier.size(20.dp), tint = tone)
        }
      }
      if (query.isBlank() && !expanded && control.rows.any { it.more }) item {
        TextButton(onClick = { expanded = true }, modifier = Modifier.padding(horizontal = 12.dp)) {
          Text(if (zh) "更多" else "More", color = colors.ink2)
          Icon(Icons.Filled.KeyboardArrowDown, null, tint = colors.muted)
        }
      }
      if (visible.isEmpty()) item {
        Text(if (zh) "没有匹配项" else "No matches", Modifier.padding(20.dp), color = colors.muted)
      }
    }
  }
}
