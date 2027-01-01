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
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.SlashMenu
import codes.latch.core.SlashOption

/** What `/` offers in this session. A press only changes the draft; nothing is sent from here. */
@Composable
internal fun SlashSuggestions(menu: SlashMenu, harnessId: String?, isZh: Boolean, onChoose: (SlashOption) -> Unit) {
  val colors = LocalLatchColors.current
  val shape = RoundedCornerShape(10.dp)
  val searching = menu.token.query.isNotEmpty()
  // Another query is another list, read from its top.
  val scroll = remember(menu.token.query) { LazyListState() }
  fun source(kind: SlashOption.Kind) = when (kind) {
    SlashOption.Kind.COMMAND -> engineDisplayName(harnessId)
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
      .heightIn(max = 216.dp)
      .testTag("slash_command_menu"),
  ) {
    menu.notice?.let { words ->
      item(key = "notice", contentType = "notice") {
        Text(words, style = MaterialTheme.typography.bodySmall, color = colors.muted,
          modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp).testTag("slash_notice"))
      }
    }
    if (searching) items(menu.options, key = { it.id }, contentType = { "option" }) { SlashRow(it, source(it.kind), onChoose) }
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
