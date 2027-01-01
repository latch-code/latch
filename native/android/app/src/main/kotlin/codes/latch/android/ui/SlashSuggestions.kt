package codes.latch.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.model.DraftCommandTarget
import codes.latch.android.model.LatchUiState
import codes.latch.android.model.commandTarget
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.DraftCommands
import codes.latch.core.SlashContext
import codes.latch.core.SlashMenu
import codes.latch.core.SlashMenus
import codes.latch.core.SlashOption
import kotlinx.coroutines.CancellationException

/** Read once per target while the slash menu is open. Changing the project must remove old suggestions before any await. */
@Composable
internal fun DraftSlashSuggestions(
  state: LatchUiState, field: TextFieldValue, harness: String, project: String?, worktree: Boolean,
  menuHeight: Dp, read: suspend (DraftCommandTarget) -> DraftCommands?, edit: (TextFieldValue) -> Unit,
) {
  val target = remember(state.projectAccess, state.activeHostId, state.contentWindowOpen, state.privacyCurtainVisible,
    state.connectionState, state.availableProjects, state.unavailableProjects, state.slashHarnesses, state.sessions, harness, project, worktree) {
    state.commandTarget(harness, project, worktree)
  } ?: return
  key(target) {
    var cached by remember { mutableStateOf<DraftCommands?>(null) }
    var loading by remember { mutableStateOf(true) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(target) {
      try {
        cached = read(target)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        failed = true
      } finally {
        loading = false
      }
    }
    val zh = state.isZh
    val context = SlashContext(builtIn = false, canRun = target.access.writable, pending = state.pendingWrite != null,
      started = false, projectId = project, harnessId = harness, listsCommands = harness !in state.slashHarnesses.unlisted)
    val menu = remember(field, cached, context, state.promptTemplates, zh) {
      SlashMenus.menu(field.text, field.selection.start, cached?.commands, state.promptTemplates, context, zh, cached?.skills.orEmpty())
    }
    if (menu != null) {
      val notice = when {
        loading -> if (zh) "正在读取命令列表…" else "Loading commands…"
        failed -> if (zh) "命令列表暂不可用。重新输入 / 可重试。" else "Commands unavailable. Type / again to retry."
        cached?.previous == true && menu.options.any { it.kind == SlashOption.Kind.COMMAND || it.kind == SlashOption.Kind.SKILL } ->
          if (zh) "来自上次会话" else "From a previous session"
        else -> menu.notice
      }
      SlashSuggestions(menu.copy(notice = notice), harness, zh, menuHeight) { option ->
        SlashMenus.complete(menu, option, field.text)?.let { edit(TextFieldValue(it.text, TextRange(it.selectionStart, it.selectionEnd))) }
      }
    }
  }
}

/** What `/` offers in this session. A press only changes the draft; nothing is sent from here. */
@Composable
internal fun SlashSuggestions(
  menu: SlashMenu, harnessId: String?, isZh: Boolean, maxHeight: Dp = 216.dp, onChoose: (SlashOption) -> Unit,
) {
  val colors = LocalLatchColors.current
  val shape = RoundedCornerShape(10.dp)
  val searching = menu.token.query.isNotEmpty()
  // Another query is another list, read from its top.
  val scroll = remember(menu.token.query) { LazyListState() }
  fun source(kind: SlashOption.Kind) = when (kind) {
    SlashOption.Kind.COMMAND -> engineDisplayName(harnessId)
    SlashOption.Kind.SKILL -> if (isZh) "技能" else "Skills"
    SlashOption.Kind.TEMPLATE -> if (isZh) "提示模板" else "Prompt templates"
    SlashOption.Kind.ACTION -> "Latch"
  }
  LazyColumn(
    state = scroll,
    contentPadding = PaddingValues(vertical = 4.dp),
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 12.dp, vertical = 4.dp)
      .clip(shape)
      .background(colors.raised)
      .border(1.dp, colors.lineStrong, shape)
      .heightIn(max = maxHeight)
      .testTag("slash_command_menu"),
  ) {
    menu.notice?.let { words ->
      item(key = "notice", contentType = "notice") {
        Text(words, style = MaterialTheme.typography.bodySmall, color = colors.muted,
          modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp).testTag("slash_notice"))
      }
    }
    if (searching || maxHeight < 148.dp) items(menu.options, key = { it.id }, contentType = { "option" }) {
      SlashRow(it, source(it.kind), onChoose)
    }
    else for ((kind, options) in menu.options.groupBy { it.kind }) {
      item(key = "heading:$kind", contentType = "heading") {
        Row(
          modifier = Modifier.padding(start = 14.dp, end = 14.dp, top = 6.dp, bottom = 2.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          if (kind == SlashOption.Kind.COMMAND) EngineTile(harnessId = harnessId, size = 12.dp)
          Text(source(kind), style = MaterialTheme.typography.labelMedium, color = colors.muted)
        }
      }
      items(options, key = { it.id }, contentType = { "option" }) { SlashRow(it, null, onChoose) }
    }
  }
}

/** `source`: where the row comes from, said while the kinds are mixed. */
@Composable
private fun SlashRow(option: SlashOption, source: String?, onChoose: (SlashOption) -> Unit) {
  val colors = LocalLatchColors.current
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .clickable(enabled = !option.unavailable, role = Role.Button) { onChoose(option) }
      .heightIn(min = 48.dp)
      .padding(horizontal = 14.dp, vertical = 5.dp)
      .testTag("slash_option_${option.label.drop(1)}"),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    Column(Modifier.weight(1f)) {
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
          text = remember(option) { emphasized(option) },
          fontFamily = FontFamily.Monospace,
          fontSize = 13.sp,
          color = if (option.unavailable) colors.muted else colors.ink,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f, fill = false),
        )
        for (aside in listOfNotNull(option.alias, option.inputHint)) {
          Text(aside, fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = colors.muted, maxLines = 1,
            overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        }
      }
      if (option.description.isNotBlank())
        Text(option.description, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
    (option.scope ?: source)?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = colors.muted, maxLines = 1) }
  }
}

private fun emphasized(option: SlashOption) = buildAnnotatedString {
  append(option.label)
  for (at in option.matched) {
    val start = if (option.label[at].isLowSurrogate()) at - 1 else at
    addStyle(SpanStyle(fontWeight = FontWeight.Bold), start, start + Character.charCount(option.label.codePointAt(start)))
  }
}
